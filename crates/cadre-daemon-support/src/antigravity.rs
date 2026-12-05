//! Read-only reader for Antigravity's `conversation_summaries.db`.
//!
//! Antigravity CLI (`~/.gemini/antigravity-cli/`) and Antigravity IDE (`~/.gemini/antigravity/`)
//! store append-only JSONL transcripts under `brain/<conversation_id>/.system_generated/logs/transcript.jsonl`,
//! while keeping workspace URIs, AI-generated titles, and subagent parent links in the sibling
//! SQLite database `conversation_summaries.db` (WAL mode).
//!
//! This module opens that database strictly read-only with a short busy timeout so CADRE never
//! creates, migrates, or blocks a live Antigravity writer.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use rusqlite::{Connection, OpenFlags};

/// One row from Antigravity's `conversation_summaries` table.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AntigravitySummary {
    pub conversation_id: String,
    pub title: String,
    pub workspace_uris: String,
    pub parent_conversation_id: String,
    pub agent_name: String,
    pub nesting_depth: i64,
}

/// File stamp covering both the main SQLite file and its `-wal` sidecar.
///
/// In WAL mode a live writer appends new conversations and title updates to `*-wal` without
/// touching the main database file's mtime or size until a checkpoint, so both files must be
/// stamped to detect fresh writes.
pub type AntigravityDbStamp = (Option<(SystemTime, u64)>, Option<(SystemTime, u64)>);

fn file_stamp(path: &Path) -> Option<(SystemTime, u64)> {
    let meta = std::fs::metadata(path).ok()?;
    Some((meta.modified().ok()?, meta.len()))
}

fn wal_path(db_path: &Path) -> PathBuf {
    let mut os = db_path.as_os_str().to_os_string();
    os.push("-wal");
    PathBuf::from(os)
}

/// Current `(db, wal)` stamp for `db_path`, or `None` when the main database file is absent.
#[must_use]
pub fn db_stamp(db_path: &Path) -> Option<AntigravityDbStamp> {
    let main = file_stamp(db_path)?;
    Some((Some(main), file_stamp(&wal_path(db_path))))
}

/// Safety ceiling on combined `.db` + `-wal` size before reading summaries into memory.
const MAX_DB_BYTES: u64 = 64 * 1024 * 1024;
/// Safety ceiling on rows loaded from `conversation_summaries`.
const MAX_SUMMARY_ROWS: usize = 50_000;

/// Read rows from `conversation_summaries.db` without writing or creating any file.
///
/// Returns `None` if the database does not exist, exceeds [`MAX_DB_BYTES`], cannot be opened
/// read-only, or does not contain a readable `conversation_summaries` table.
#[must_use]
pub fn read_conversation_summaries(db_path: &Path) -> Option<HashMap<String, AntigravitySummary>> {
    let main_meta = std::fs::metadata(db_path).ok()?;
    if !main_meta.is_file() {
        return None;
    }
    let wal_len = std::fs::metadata(wal_path(db_path))
        .ok()
        .map_or(0, |meta| meta.len());
    if main_meta.len().saturating_add(wal_len) > MAX_DB_BYTES {
        return None;
    }
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    let _ = conn.busy_timeout(Duration::from_millis(200));
    let mut stmt = conn
        .prepare(
            "SELECT SUBSTR(COALESCE(conversation_id, ''), 1, 256), \
                    SUBSTR(COALESCE(title, ''), 1, 1024), \
                    SUBSTR(COALESCE(workspace_uris, ''), 1, 16384), \
                    SUBSTR(COALESCE(parent_conversation_id, ''), 1, 256), \
                    SUBSTR(COALESCE(agent_name, ''), 1, 256), \
                    COALESCE(nesting_depth, 0) \
             FROM conversation_summaries \
             LIMIT ?1",
        )
        .ok()?;
    let rows = stmt
        .query_map([MAX_SUMMARY_ROWS as i64], |row| {
            Ok(AntigravitySummary {
                conversation_id: row.get(0)?,
                title: row.get(1)?,
                workspace_uris: row.get(2)?,
                parent_conversation_id: row.get(3)?,
                agent_name: row.get(4)?,
                nesting_depth: row.get(5)?,
            })
        })
        .ok()?;
    let mut out = HashMap::new();
    for row in rows.flatten().take(MAX_SUMMARY_ROWS) {
        if !row.conversation_id.is_empty() {
            out.insert(row.conversation_id.clone(), row);
        }
    }
    Some(out)
}

/// Test helper for seeding a `conversation_summaries.db` using the real schema without requiring
/// downstream test suites to depend directly on `rusqlite`.
#[doc(hidden)]
pub fn seed_conversation_summaries_for_test(
    db_path: &Path,
    rows: &[AntigravitySummary],
) -> Result<(), String> {
    let conn = Connection::open(db_path).map_err(|e| e.to_string())?;
    conn.execute_batch(
        "CREATE TABLE conversation_summaries (
             conversation_id TEXT PRIMARY KEY,
             title TEXT NOT NULL DEFAULT '',
             workspace_uris TEXT NOT NULL DEFAULT '',
             parent_conversation_id TEXT NOT NULL DEFAULT '',
             agent_name TEXT NOT NULL DEFAULT '',
             nesting_depth INTEGER NOT NULL DEFAULT 0
         );",
    )
    .map_err(|e| e.to_string())?;
    for row in rows {
        conn.execute(
            "INSERT INTO conversation_summaries \
             (conversation_id, title, workspace_uris, parent_conversation_id, agent_name, nesting_depth) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            (
                row.conversation_id.as_str(),
                row.title.as_str(),
                row.workspace_uris.as_str(),
                row.parent_conversation_id.as_str(),
                row.agent_name.as_str(),
                row.nesting_depth,
            ),
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn create_schema(conn: &Connection) {
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE conversation_summaries (
                 conversation_id TEXT PRIMARY KEY,
                 title TEXT NOT NULL DEFAULT '',
                 workspace_uris TEXT NOT NULL DEFAULT '',
                 parent_conversation_id TEXT NOT NULL DEFAULT '',
                 agent_name TEXT NOT NULL DEFAULT '',
                 nesting_depth INTEGER NOT NULL DEFAULT 0
             );",
        )
        .expect("schema");
    }

    #[test]
    fn reads_wal_mode_rows_and_detects_uncheckpointed_updates() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db_path = dir.path().join("conversation_summaries.db");
        let writer = Connection::open(&db_path).expect("writer");
        create_schema(&writer);
        writer
            .execute(
                "INSERT INTO conversation_summaries \
                 (conversation_id, title, workspace_uris, parent_conversation_id, agent_name, nesting_depth) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                (
                    "221a859c-be91-49b6-9d8a-099405791e24",
                    "Fix Blender PR Bug",
                    r#"["file:///D:/cadre"]"#,
                    "",
                    "",
                    0i64,
                ),
            )
            .expect("insert parent");

        let stamp_before = db_stamp(&db_path).expect("stamp before");
        let first = read_conversation_summaries(&db_path).expect("first read");
        assert_eq!(first.len(), 1);
        assert_eq!(
            first["221a859c-be91-49b6-9d8a-099405791e24"].title,
            "Fix Blender PR Bug"
        );
        assert_eq!(
            first["221a859c-be91-49b6-9d8a-099405791e24"].workspace_uris,
            r#"["file:///D:/cadre"]"#
        );

        writer
            .execute(
                "INSERT INTO conversation_summaries \
                 (conversation_id, title, workspace_uris, parent_conversation_id, agent_name, nesting_depth) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                (
                    "c02f99cb-93ec-49a4-8f4b-7c41505b46a0",
                    "",
                    r#"["file:///D:/cadre"]"#,
                    "221a859c-be91-49b6-9d8a-099405791e24",
                    "research",
                    1i64,
                ),
            )
            .expect("insert child");

        let stamp_after = db_stamp(&db_path).expect("stamp after");
        assert_ne!(
            stamp_before, stamp_after,
            "WAL write must advance the stamp"
        );
        let second = read_conversation_summaries(&db_path).expect("second read");
        assert_eq!(second.len(), 2);
        assert_eq!(
            second["c02f99cb-93ec-49a4-8f4b-7c41505b46a0"].parent_conversation_id,
            "221a859c-be91-49b6-9d8a-099405791e24"
        );
        assert_eq!(
            second["c02f99cb-93ec-49a4-8f4b-7c41505b46a0"].agent_name,
            "research"
        );
    }

    #[test]
    fn missing_or_corrupt_database_returns_none_without_creating_files() {
        let dir = tempfile::tempdir().expect("tempdir");
        let missing = dir.path().join("nope.db");
        assert!(read_conversation_summaries(&missing).is_none());
        assert!(!missing.exists(), "read-only open must never create a file");

        let corrupt = dir.path().join("corrupt.db");
        std::fs::write(&corrupt, b"not sqlite").expect("write");
        assert!(read_conversation_summaries(&corrupt).is_none());
    }
}
